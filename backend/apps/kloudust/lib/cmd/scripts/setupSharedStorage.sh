#!/bin/bash

# Mounts the cloud's shared storage (NAS or SAN) at /kloudust/shared, every Kloudust host mounts the same storage
# at the same path. Then moves the shared Kloudust folders (disks, metadata, snapshots, catalog, recyclebin) onto it:
#   1. Each /kloudust/<dir> becomes a symlink to /kloudust/shared/<dir>, so all other scripts keep working
#   2. The local files are moved to the shared storage
#   3. The disks of running VMs are moved live with virsh blockcopy, no VM is stopped
# Safe to re-run, resources already moved are skipped.
#
# Params
# {1} Storage type - nfs, cifs or iscsi
# {2} Storage server IP or DNS
# {3} NFS export path, CIFS share name or iSCSI target IQN
# {4} CIFS user ID, or iSCSI CHAP user ID (optional)
# {5} CIFS or iSCSI CHAP password, base64 encoded
# {6} iSCSI only - every iSCSI host as OCFS2 node number:system name:IP, comma separated, this host included

STORAGE_TYPE="{1}"
STORAGE_ADDRESS="{2}"
STORAGE_PATH="{3}"
STORAGE_USER="{4}"
STORAGE_PASSWORD_B64="{5}"
OCFS2_NODES="{6}"
NODES=`tr , '\n' <<< "$OCFS2_NODES"`      # one number:name:IP per line
SHARED=/kloudust/shared
SHARED_DIRS="catalog disks metadata snapshots recyclebin"
CIFS_CREDS=/etc/kloudust/nas.cred
EPOCH=`date +%s`
if [ -f "`which yum 2>/dev/null`" ]; then KVM_GROUP=qemu; else KVM_GROUP=libvirt; fi

function exitFailed() {
    echo Error: $1
    echo Failed
    exit 1
}


### CIFS and iSCSI

# Saves the CIFS user and password for the mount, so they are not in /etc/fstab
function writeCIFSCredentials() {
    local PASSWORD=`echo "$STORAGE_PASSWORD_B64" | base64 -d`
    # created empty and root only first, so the password is never readable by others
    if ! sudo mkdir -p `dirname $CIFS_CREDS` || ! sudo install -m 600 /dev/null $CIFS_CREDS; then
        exitFailed "Unable to create $CIFS_CREDS."
    fi
    if ! printf "username=%s\npassword=%s\n" "$STORAGE_USER" "$PASSWORD" | sudo tee $CIFS_CREDS > /dev/null; then
        exitFailed "Unable to write $CIFS_CREDS."
    fi
}

# Prints /etc/ocfs2/cluster.conf with every host in $NODES
function ocfs2ClusterConf() {
    printf "cluster:\n\tnode_count = %s\n\theartbeat_mode = local\n\tname = kloudust\n" `wc -l <<< "$NODES"`
    while IFS=: read NUM NAME IP; do
        printf "\nnode:\n\tip_port = 7777\n\tip_address = %s\n\tnumber = %s\n\tname = %s\n\tcluster = kloudust\n" $IP $NUM $NAME
    done <<< "$NODES"
}

# iSCSI gives every host the same raw disk, the OCFS2 cluster filesystem lets them all mount it at once. OCFS2 needs
# every host to list every other one by system name and reach it on TCP 7777 (addHost.sh opens it).
function joinOCFS2Cluster() {
    if ! cut -d: -f2 <<< "$NODES" | grep -qxF "`uname -n`"; then
        exitFailed "This host (`uname -n`) is not in the OCFS2 node list."
    fi
    if ! sudo mkdir -p /etc/ocfs2 || ! ocfs2ClusterConf | sudo tee /etc/ocfs2/cluster.conf > /dev/null; then
        exitFailed "Unable to write /etc/ocfs2/cluster.conf."
    fi

    # o2cb starts the kloudust cluster at boot
    if ! sudo touch /etc/default/o2cb ||
       ! sudo sed -i '/^O2CB_ENABLED=/d; /^O2CB_BOOTCLUSTER=/d' /etc/default/o2cb ||
       ! printf "O2CB_ENABLED=true\nO2CB_BOOTCLUSTER=kloudust\n" | sudo tee -a /etc/default/o2cb > /dev/null; then
        exitFailed "Unable to write /etc/default/o2cb."
    fi
    # register-cluster adds new nodes to a running cluster too, but it can't drop or renumber one
    if ! sudo systemctl enable --now o2cb || ! sudo o2cb register-cluster kloudust; then
        exitFailed "Unable to start the OCFS2 cluster."
    fi
    for NAME in `cut -d: -f2 <<< "$NODES"`; do
        if [ ! -d /sys/kernel/config/cluster/kloudust/node/$NAME ]; then
            exitFailed "The running OCFS2 cluster did not take $NAME, its number may have belonged to a deleted host. Stop the VMs, unmount $SHARED and run systemctl restart o2cb, then retry."
        fi
    done
}

# Logs in to the iSCSI target and sets ISCSI_DISK to the disk it exports
function loginISCSITarget() {
    local PORTAL=`getent ahostsv4 $STORAGE_ADDRESS | awk '{print $1; exit}'`
    if [ -z "$PORTAL" ]; then exitFailed "Unable to resolve $STORAGE_ADDRESS."; fi
    local ISCSI="sudo iscsiadm -m node -T $STORAGE_PATH -p $PORTAL"

    if ! sudo iscsiadm -m discovery -t sendtargets -p $PORTAL > /dev/null || ! $ISCSI -o update -n node.startup -v automatic; then
        exitFailed "iSCSI target $STORAGE_PATH not found on $STORAGE_ADDRESS."
    fi
    if [ -n "$STORAGE_USER" ]; then
        local PASSWORD=`echo "$STORAGE_PASSWORD_B64" | base64 -d`
        if ! $ISCSI -o update -n node.session.auth.authmethod -v CHAP ||
           ! $ISCSI -o update -n node.session.auth.username -v "$STORAGE_USER" ||
           ! $ISCSI -o update -n node.session.auth.password -v "$PASSWORD"; then
            exitFailed "Unable to set the iSCSI CHAP login."
        fi
    fi
    local SESSION=`sudo iscsiadm -m session 2>/dev/null | awk -v t=$STORAGE_PATH '$4==t'`
    if [ -z "$SESSION" ] && ! $ISCSI --login; then        # a re-run is already logged in
        exitFailed "iSCSI login to $STORAGE_PATH failed, check the CHAP user and password."
    fi

    local DISKS
    for T in 1 2 3 4 5 6 7 8 9 10; do   # the disk shows up shortly after the login
        DISKS=`ls /dev/disk/by-path/ 2>/dev/null | grep -F -- "-iscsi-$STORAGE_PATH-lun-" | grep -v -- -part`
        if [ -n "$DISKS" ]; then break; fi
        sleep 1
    done
    if [ `wc -w <<< "$DISKS"` != 1 ]; then exitFailed "iSCSI target $STORAGE_PATH must export exactly one LUN, found: `echo $DISKS`"; fi
    ISCSI_DISK=`readlink -f /dev/disk/by-path/$DISKS`
}

# The first host to mount a blank iSCSI disk formats it. A disk holding anything other than OCFS2 is left alone.
function formatISCSIDiskIfBlank() {
    local SIGNATURES
    if ! SIGNATURES=`sudo wipefs --no-act --noheadings --output TYPE $ISCSI_DISK`; then exitFailed "Unable to read $ISCSI_DISK."; fi
    if [ "$SIGNATURES" == "ocfs2" ]; then return; fi
    if [ -n "$SIGNATURES" ]; then exitFailed "The iSCSI disk already holds data (`echo $SIGNATURES`), not formatting it."; fi

    echo Formatting the blank iSCSI disk $ISCSI_DISK with OCFS2
    # shortcut: 16 slots, so at most 16 hosts mount the disk at once. Raise it with tunefs.ocfs2 -N when the cloud grows.
    if ! sudo mkfs.ocfs2 -T vmstore -N 16 -L kloudust $ISCSI_DISK; then exitFailed "Unable to format $ISCSI_DISK."; fi
}


### Moving the Kloudust folders

# Local copies of a shared folder: /kloudust/local/<dir>, and /kloudust/local/<dir>.premigration which is a real
# /kloudust/<dir> folder from an older layout, moved aside so the symlink can take its place
function localCopiesOf() {
    for C in /kloudust/local/$1 /kloudust/local/$1.premigration; do
        if [ -d $C ]; then echo $C; fi
    done
}

# Points /kloudust/$1 to $SHARED/$1. Done before any data is copied, so anything starting during the move
# (eg a VM) uses the shared copy, or fails if it isn't there yet, but never uses a stale local copy.
function linkDirToShared() {
    local LINK=/kloudust/$1 TARGET=$SHARED/$1 ASIDE=/kloudust/local/$1.premigration
    if ! sudo mkdir -p $TARGET; then exitFailed "Unable to create $TARGET."; fi
    if getent group $KVM_GROUP > /dev/null; then sudo chgrp $KVM_GROUP $TARGET; fi

    if [ -d "$LINK" ] && [ ! -L "$LINK" ]; then     # running VMs keep their open files across the rename
        if [ -e $ASIDE ]; then exitFailed "Both $LINK and $ASIDE exist, merge them first."; fi
        if ! sudo mkdir -p /kloudust/local || ! sudo mv "$LINK" $ASIDE; then exitFailed "Unable to move $LINK aside."; fi
    fi
    # swapped in with one rename, so /kloudust/$1 is never missing
    if [ "`readlink -f $LINK`" != "$TARGET" ]; then
        if ! sudo ln -sfn $TARGET $LINK.kdnew || ! sudo mv -T $LINK.kdnew $LINK; then exitFailed "Unable to link $LINK to $TARGET."; fi
    fi
}

# Prints the file names of the local disks running VMs have open, they are moved live instead of copied
function localDisksOfRunningVMs() {
    if ! command -v virsh > /dev/null; then return; fi
    for VM in `sudo virsh list --name`; do
        sudo virsh domblklist $VM --details | awk '$2=="disk" {print $4}' | grep -v "^$SHARED/" | xargs -r -n1 basename
    done
}

# Moves the local copies of /kloudust/$1 to $SHARED/$1, except the files named in $2 (disks running VMs still use)
function moveLocalToShared() {
    local TARGET=$SHARED/$1 KEEP="$2" EXCLUDES=`mktemp`
    echo "$KEEP" > $EXCLUDES
    for SRC in `localCopiesOf $1`; do
        # rsync checks each file and renames it into place only when complete, then deletes the local file
        if ! sudo rsync -a --ignore-existing --remove-source-files --exclude-from=$EXCLUDES "$SRC/" "$TARGET/"; then
            rm -f $EXCLUDES
            exitFailed "Unable to copy $SRC to $TARGET, files not yet copied are still in $SRC."
        fi
        # rsync skips files already on the shared storage (names are unique across the cloud), delete those too
        for F in `sudo find "$SRC" -type f`; do
            if ! grep -qxF "`basename "$F"`" <<< "$KEEP"; then sudo rm -f "$F"; fi
        done
        sudo find "$SRC" -depth -type d -empty -delete
    done
    rm -f $EXCLUDES
}

# Moves the disks running VM $1 has open from local storage to $SHARED/disks, the VM keeps running
function moveVMDisksLive() {
    local VM=$1 QEMU_PID LOCAL_DISKS=`readlink -f /kloudust/local`/disks
    QEMU_PID=`sudo cat /run/libvirt/qemu/$VM.pid` || exitFailed "Unable to find the QEMU process of $VM."

    while read T F; do
        if [[ "$F" == $SHARED/* ]]; then continue; fi    # already moved
        if [[ "$F" != /kloudust/disks/* ]] && [[ "$F" != /kloudust/local/disks/* ]]; then continue; fi
        local B=`basename "$F"`
        local DEST=$SHARED/disks/$B
        # /kloudust/disks is the shared folder now, only a disk QEMU has open from a local copy needs moving.
        # A VM started after the swap already runs from $DEST.
        if ! sudo find /proc/$QEMU_PID/fd -lname "$LOCAL_DISKS*/$B*" | grep -q .; then continue; fi

        if sudo virsh blockjob $VM $T --info 2>/dev/null | grep -q "Block Copy"; then
            echo Cancelling the disk copy of $VM $T left over from an interrupted run
            if ! sudo virsh blockjob $VM $T --abort; then exitFailed "Unable to cancel the old disk copy of $VM $T."; fi
        fi
        echo Moving $VM disk $F to $DEST
        sudo rm -f "$DEST"    # partial copy from an interrupted run, the VM still uses its local disk
        if ! sudo virsh blockcopy $VM $T --dest "$DEST" --format qcow2 --wait --verbose --pivot --transient-job; then
            sudo rm -f "$DEST"
            exitFailed "Live disk move failed for $VM disk $F, the VM is still running from its local disk."
        fi
        for C in `localCopiesOf disks`; do sudo rm -f "$C/$B"; done     # stale now, the VM writes to $DEST
    done <<< "`sudo virsh domblklist $VM --details | awk '$2=="disk" {print $3, $4}'`"

    # blockcopy points the running VM at $SHARED/disks, keep its saved config on the stable /kloudust/disks path.
    # --security-info keeps its VNC password, the console needs it.
    local XMLFILE=`mktemp`
    if ! sudo virsh dumpxml --inactive --security-info $VM | sed "s|$SHARED/disks/|/kloudust/disks/|g" > $XMLFILE ||
       ! sudo virsh define $XMLFILE; then
        rm -f $XMLFILE
        exitFailed "Unable to update the saved config of $VM."
    fi
    rm -f $XMLFILE
}


printf "Checking storage client software\n"    # installed by addHost.sh, hosts added before need it installed by hand
if [ "$STORAGE_TYPE" == "cifs" ]; then TOOLS=mount.cifs
elif [ "$STORAGE_TYPE" == "iscsi" ]; then TOOLS="iscsiadm o2cb mkfs.ocfs2"
else TOOLS=mount.nfs; fi
for C in $TOOLS rsync; do
    if ! PATH=$PATH:/sbin:/usr/sbin command -v $C > /dev/null; then
        exitFailed "$C is missing, install nfs-utils (RHEL) or nfs-common (Ubuntu), cifs-utils, open-iscsi and ocfs2-tools (Ubuntu only) and rsync on this host."
    fi
done
if [ "$STORAGE_TYPE" == "iscsi" ] && ! sudo modinfo ocfs2 > /dev/null 2>&1; then
    exitFailed "The ocfs2 kernel module is missing, install linux-modules-extra-`uname -r`."
fi
if ! sudo grep -qxF "file_lockspace_dir = \"$SHARED/.lockspace\"" /etc/libvirt/qemu-lockd.conf 2>/dev/null; then
    exitFailed "This host was added before shared storage support, prepare it by hand the way addHost.sh does: virtlockd with its lock files in $SHARED/.lockspace, libvirtd waiting for $SHARED, TCP 7777 open (iSCSI) and SELinux virt_use_nfs and virt_use_samba (RHEL)."
fi


printf "\n\nMounting the shared storage at $SHARED\n"
if ! sudo mkdir -p $SHARED /kloudust/local; then exitFailed "Unable to create $SHARED."; fi
if [ "$STORAGE_TYPE" == "cifs" ]; then
    writeCIFSCredentials
    # shortcut: noperm skips client side permission checks as libvirt can't chown on CIFS, any local user on the host
    # can read the VM disks. Upgrade to NFS, or CIFS with unix extensions, if hosts are not dedicated to Kloudust.
    FSTAB_LINE="//$STORAGE_ADDRESS/$STORAGE_PATH $SHARED cifs credentials=$CIFS_CREDS,vers=3.0,noperm,file_mode=0660,dir_mode=0770,_netdev,nofail 0 0"
elif [ "$STORAGE_TYPE" == "iscsi" ]; then
    joinOCFS2Cluster
    loginISCSITarget
    formatISCSIDiskIfBlank
    DISK_UUID=`sudo blkid -p -o value -s UUID $ISCSI_DISK`
    if [ -z "$DISK_UUID" ]; then exitFailed "Unable to read the UUID of $ISCSI_DISK."; fi
    FSTAB_LINE="UUID=$DISK_UUID $SHARED ocfs2 _netdev,x-systemd.requires=open-iscsi.service,x-systemd.requires=o2cb.service 0 0"
else
    # NFS v4.1 has working byte range locks, which virtlockd needs to stop two hosts running the same VM
    FSTAB_LINE="$STORAGE_ADDRESS:$STORAGE_PATH $SHARED nfs vers=4.1,hard,_netdev,nofail 0 0"
fi
# replaces the line a previous run added
if ! sudo sed -i "\| $SHARED |d" /etc/fstab || ! echo "$FSTAB_LINE" | sudo tee -a /etc/fstab > /dev/null; then
    exitFailed "Unable to update /etc/fstab."
fi
sudo systemctl daemon-reload
if ! mountpoint -q $SHARED && ! sudo mount $SHARED; then exitFailed "Unable to mount the shared storage."; fi
if ! mountpoint -q $SHARED; then exitFailed "Shared storage is not mounted at $SHARED."; fi

TESTFILE=$SHARED/.kdwritetest_`hostname`_$EPOCH
if ! sudo touch $TESTFILE; then
    exitFailed "Root can't write to the shared storage. Export NFS with no_root_squash or check the CIFS user's rights."
fi
if [ "$STORAGE_TYPE" == "nfs" ] && ! sudo chown 0:1 $TESTFILE; then
    sudo rm -f $TESTFILE
    exitFailed "Root can't change ownership on the NFS export, libvirt needs it. Export it with no_root_squash."
fi
sudo rm -f $TESTFILE

# Identifies the storage, hosts with the same ID share disks (used by live migration to skip copying disks)
if [ ! -f $SHARED/.kloudust_storage_id ] && ! cat /proc/sys/kernel/random/uuid | sudo tee $SHARED/.kloudust_storage_id > /dev/null; then
    exitFailed "Unable to write the storage ID."
fi
if ! sudo mkdir -p $SHARED/.lockspace; then exitFailed "Unable to create $SHARED/.lockspace."; fi


printf "\n\nPointing the shared Kloudust folders to the shared storage\n"
for D in $SHARED_DIRS; do linkDirToShared $D; done


printf "\n\nMoving the shared resources to the shared storage\n"
# listed after the swap, a VM starting from now on opens the shared path, so its local disk is never in use
RUNNING_DISKS=`localDisksOfRunningVMs`
for D in $SHARED_DIRS; do
    if [ "$D" == "disks" ]; then moveLocalToShared $D "$RUNNING_DISKS"; else moveLocalToShared $D; fi
done


if command -v virsh > /dev/null; then
    printf "\n\nMoving disks of running VMs live to the shared storage\n"
    for VM in `sudo virsh list --name`; do moveVMDisksLive $VM; done
    for C in `localCopiesOf disks`; do sudo find "$C" -depth -type d -empty -delete; done
fi
for D in $SHARED_DIRS; do
    for C in `localCopiesOf $D`; do
        echo "WARNING!! Files left in $C (a VM stopped during the move?), re-run to move them: `sudo ls -A $C | xargs`"
    done
done


echo "KD_SHARED_STORAGE_SIZE=`df -B1 --output=size $SHARED | tail -n1 | tr -d ' '`"    # addHostStorage.js saves it as the host's disk size
printf "\n\nShared storage added successfully\n"
exit 0
