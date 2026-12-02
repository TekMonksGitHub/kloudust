#!/bin/bash

# Mounts the cloud's shared storage (NAS) at /kloudust/shared - every Kloudust host mounts the same
# storage at the same path - and moves the shared Kloudust resources (disks, metadata, snapshots,
# catalog, recyclebin) onto it. /kloudust/<dir> stays a symlink, so all other scripts keep working.
# Running VMs are not stopped, their disks are moved live using virsh blockcopy. Local files are deleted
# once copied. Safe to re-run, already moved resources are skipped.
#
# Params
# {1} Storage type - nfs, cifs or iscsi
# {2} Storage server IP or DNS
# {3} NFS export path, CIFS share name or iSCSI target IQN
# {4} CIFS user ID, or iSCSI CHAP user ID (optional)
# {5} CIFS or iSCSI CHAP password, base64 encoded
# {6} iSCSI only - every iSCSI host as OCFS2 node number:system name:IP, comma separated, this host included

NAS_TYPE="{1}"
NAS_ADDRESS="{2}"
NAS_PATH="{3}"
NAS_USER="{4}"
NAS_PASSWORD_B64="{5}"
OCFS2_NODES="{6}"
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

# Local copies of a shared folder: /kloudust/local/<dir>, or /kloudust/local/<dir>.premigration which is a real
# /kloudust/<dir> folder from an older layout, renamed so the symlink can take its place
function localCopiesOf() {
    for C in /kloudust/local/$1 /kloudust/local/$1.premigration; do if [ -d $C ]; then echo $C; fi; done
}

# Points /kloudust/$1 to $SHARED/$1. Done before any data is copied, so anything starting during the move
# (eg a VM) uses the shared copy, or fails if it isn't there yet, but never uses a stale local copy.
function linkDirToShared() {
    local LINK=/kloudust/$1 TARGET=$SHARED/$1
    if ! sudo mkdir -p $TARGET; then exitFailed "Unable to create $TARGET."; fi
    if getent group $KVM_GROUP > /dev/null; then sudo chgrp $KVM_GROUP $TARGET; fi
    if [ -d "$LINK" ] && [ ! -L "$LINK" ]; then     # running VMs keep their open files across the rename
        if [ -e /kloudust/local/$1.premigration ]; then exitFailed "Both $LINK and /kloudust/local/$1.premigration exist, merge them first."; fi
        if ! sudo mkdir -p /kloudust/local || ! sudo mv "$LINK" /kloudust/local/$1.premigration; then exitFailed "Unable to move $LINK aside."; fi
    fi
    if [ "`readlink -f $LINK`" != "$TARGET" ]; then
        if ! sudo ln -sfn $TARGET $LINK.kdnew || ! sudo mv -T $LINK.kdnew $LINK; then exitFailed "Unable to link $LINK to $TARGET."; fi
    fi
}

# Moves the local copies of /kloudust/$1 to $SHARED/$1, except the files named in $2 (disks running VMs still use)
function copyLocalToShared() {
    local TARGET=$SHARED/$1 KEEP="$2" EXCLUDES=`mktemp`
    echo "$KEEP" > $EXCLUDES
    for SRC in `localCopiesOf $1`; do
        # rsync checks each file and renames it into place only when complete, then deletes the local file
        if ! sudo rsync -a --ignore-existing --remove-source-files --exclude-from=$EXCLUDES "$SRC/" "$TARGET/"; then
            rm -f $EXCLUDES; exitFailed "Unable to copy $SRC to $TARGET, files not yet copied are still in $SRC."; fi
        # what's left was already on the shared storage (names are unique across the cloud) or is in use
        for F in `sudo find "$SRC" -type f`; do
            if ! grep -qxF "`basename "$F"`" <<< "$KEEP"; then sudo rm -f "$F"; fi
        done
        sudo find "$SRC" -depth -type d -empty -delete
    done
    rm -f $EXCLUDES
}

# iSCSI gives every host the same raw disk, the OCFS2 cluster filesystem lets them all mount it. OCFS2 needs every
# host to list every other one ($OCFS2_NODES) and reach it on TCP 7777 (addHost.sh opens it). Logs in to the disk,
# formats it if it is blank and sets ISCSI_DISK to it.
function joinISCSIDisk() {
    local NODES=`tr , '\n' <<< "$OCFS2_NODES"` CONF=/etc/ocfs2/cluster.conf PORTAL ISCSI DISKS SIGNATURES
    if ! awk -F: -v n="`uname -n`" '$2==n {f=1} END {exit !f}' <<< "$NODES"; then exitFailed "This host (`uname -n`) is not in the OCFS2 node list."; fi

    if ! sudo mkdir -p /etc/ocfs2 || ! { printf "cluster:\n\tnode_count = %s\n\theartbeat_mode = local\n\tname = kloudust\n" `wc -l <<< "$NODES"`
        while IFS=: read NUM NAME IP; do
            printf "\nnode:\n\tip_port = 7777\n\tip_address = %s\n\tnumber = %s\n\tname = %s\n\tcluster = kloudust\n" $IP $NUM $NAME
        done <<< "$NODES"; } | sudo tee $CONF > /dev/null; then exitFailed "Unable to write $CONF."; fi
    if ! sudo touch /etc/default/o2cb || ! sudo sed -i '/^O2CB_ENABLED=/d; /^O2CB_BOOTCLUSTER=/d' /etc/default/o2cb ||
        ! printf "O2CB_ENABLED=true\nO2CB_BOOTCLUSTER=kloudust\n" | sudo tee -a /etc/default/o2cb > /dev/null; then exitFailed "Unable to write /etc/default/o2cb."; fi
    # register-cluster adds new nodes to a running cluster too, but it can't drop or renumber one
    if ! sudo systemctl enable --now o2cb || ! sudo o2cb register-cluster kloudust; then exitFailed "Unable to start the OCFS2 cluster."; fi
    for NAME in `cut -d: -f2 <<< "$NODES"`; do if [ ! -d /sys/kernel/config/cluster/kloudust/node/$NAME ]; then
        exitFailed "The running OCFS2 cluster did not take $NAME, its number may have belonged to a deleted host. Stop the VMs, unmount $SHARED and run systemctl restart o2cb, then retry."; fi; done

    PORTAL=`getent ahostsv4 $NAS_ADDRESS | awk '{print $1; exit}'`
    if [ -z "$PORTAL" ]; then exitFailed "Unable to resolve $NAS_ADDRESS."; fi
    ISCSI="sudo iscsiadm -m node -T $NAS_PATH -p $PORTAL"
    if ! sudo iscsiadm -m discovery -t sendtargets -p $PORTAL > /dev/null || ! $ISCSI -o update -n node.startup -v automatic; then
        exitFailed "iSCSI target $NAS_PATH not found on $NAS_ADDRESS."; fi
    if [ -n "$NAS_USER" ] && { ! $ISCSI -o update -n node.session.auth.authmethod -v CHAP || ! $ISCSI -o update -n node.session.auth.username -v "$NAS_USER" ||
        ! $ISCSI -o update -n node.session.auth.password -v "`echo "$NAS_PASSWORD_B64" | base64 -d`"; }; then exitFailed "Unable to set the iSCSI CHAP login."; fi
    if ! sudo iscsiadm -m session 2>/dev/null | awk -v t=$NAS_PATH '$4==t {f=1} END {exit !f}' && ! $ISCSI --login; then
        exitFailed "iSCSI login to $NAS_PATH failed, check the CHAP user and password."; fi
    for T in 1 2 3 4 5 6 7 8 9 10; do   # the disk shows up shortly after the login
        DISKS=`ls /dev/disk/by-path/ 2>/dev/null | grep -F -- "-iscsi-$NAS_PATH-lun-" | grep -v -- -part`
        if [ -n "$DISKS" ]; then break; else sleep 1; fi
    done
    if [ `wc -w <<< "$DISKS"` != 1 ]; then exitFailed "iSCSI target $NAS_PATH must export exactly one LUN, found: `echo $DISKS`"; fi
    ISCSI_DISK=`readlink -f /dev/disk/by-path/$DISKS`

    if ! SIGNATURES=`sudo wipefs --no-act --noheadings --output TYPE $ISCSI_DISK`; then exitFailed "Unable to read $ISCSI_DISK."; fi
    if [ -z "$SIGNATURES" ]; then
        echo Formatting the blank iSCSI disk $ISCSI_DISK with OCFS2
        # shortcut: 16 slots, so at most 16 hosts mount the disk at once. Raise it with tunefs.ocfs2 -N when the cloud grows.
        if ! sudo mkfs.ocfs2 -T vmstore -N 16 -L kloudust $ISCSI_DISK; then exitFailed "Unable to format $ISCSI_DISK."; fi
    elif [ "$SIGNATURES" != "ocfs2" ]; then exitFailed "The iSCSI disk already holds data (`echo $SIGNATURES`), not formatting it."; fi
}


printf "Checking storage client software\n"    # installed by addHost.sh, hosts added before need it installed by hand
if [ "$NAS_TYPE" == "cifs" ]; then TOOLS=mount.cifs; elif [ "$NAS_TYPE" == "iscsi" ]; then TOOLS="iscsiadm o2cb mkfs.ocfs2"; else TOOLS=mount.nfs; fi
for C in $TOOLS rsync; do
    if ! PATH=$PATH:/sbin:/usr/sbin command -v $C > /dev/null; then
        exitFailed "$C is missing, install nfs-utils (RHEL) or nfs-common (Ubuntu), cifs-utils, open-iscsi and ocfs2-tools (Ubuntu only) and rsync on this host."; fi
done
if [ "$NAS_TYPE" == "iscsi" ] && ! sudo modinfo ocfs2 > /dev/null 2>&1; then exitFailed "The ocfs2 kernel module is missing, install linux-modules-extra-`uname -r`."; fi
if ! sudo grep -qxF "file_lockspace_dir = \"$SHARED/.lockspace\"" /etc/libvirt/qemu-lockd.conf 2>/dev/null; then
    exitFailed "This host was added before shared storage support, prepare it by hand the way addHost.sh does: virtlockd with its lock files in $SHARED/.lockspace, libvirtd waiting for $SHARED, TCP 7777 open (iSCSI) and SELinux virt_use_nfs and virt_use_samba (RHEL)."; fi


printf "\n\nMounting the shared storage at $SHARED\n"
if ! sudo mkdir -p $SHARED /kloudust/local; then exitFailed "Unable to create $SHARED."; fi
if [ "$NAS_TYPE" == "cifs" ]; then
    if ! sudo mkdir -p `dirname $CIFS_CREDS` || ! sudo install -m 600 /dev/null $CIFS_CREDS; then exitFailed "Unable to create $CIFS_CREDS."; fi
    if ! printf "username=%s\npassword=%s\n" "$NAS_USER" "`echo "$NAS_PASSWORD_B64" | base64 -d`" | sudo tee $CIFS_CREDS > /dev/null; then
        exitFailed "Unable to write $CIFS_CREDS."; fi
    # shortcut: noperm skips client side permission checks as libvirt can't chown on CIFS, any local user on the host
    # can read the VM disks. Upgrade to NFS, or CIFS with unix extensions, if hosts are not dedicated to Kloudust.
    FSTAB_LINE="//$NAS_ADDRESS/$NAS_PATH $SHARED cifs credentials=$CIFS_CREDS,vers=3.0,noperm,file_mode=0660,dir_mode=0770,_netdev,nofail 0 0"
elif [ "$NAS_TYPE" == "iscsi" ]; then
    joinISCSIDisk
    DISK_UUID=`sudo blkid -p -o value -s UUID $ISCSI_DISK`
    if [ -z "$DISK_UUID" ]; then exitFailed "Unable to read the UUID of $ISCSI_DISK."; fi
    FSTAB_LINE="UUID=$DISK_UUID $SHARED ocfs2 _netdev,nofail,x-systemd.requires=open-iscsi.service,x-systemd.requires=o2cb.service 0 0"
else
    # NFS v4.1 has working byte range locks, which virtlockd needs to stop two hosts running the same VM
    FSTAB_LINE="$NAS_ADDRESS:$NAS_PATH $SHARED nfs vers=4.1,hard,_netdev,nofail 0 0"
fi
if ! sudo sed -i "\| $SHARED |d" /etc/fstab || ! echo "$FSTAB_LINE" | sudo tee -a /etc/fstab > /dev/null; then exitFailed "Unable to update /etc/fstab."; fi
sudo systemctl daemon-reload
if ! mountpoint -q $SHARED && ! sudo mount $SHARED; then exitFailed "Unable to mount the shared storage."; fi
if ! mountpoint -q $SHARED; then exitFailed "Shared storage is not mounted at $SHARED."; fi

TESTFILE=$SHARED/.kdwritetest_`hostname`_$EPOCH
if ! sudo touch $TESTFILE; then exitFailed "Root can't write to the shared storage. Export NFS with no_root_squash or check the CIFS user's rights."; fi
if [ "$NAS_TYPE" == "nfs" ] && ! sudo chown 0:1 $TESTFILE; then
    sudo rm -f $TESTFILE; exitFailed "Root can't change ownership on the NFS export, libvirt needs it. Export it with no_root_squash."; fi
sudo rm -f $TESTFILE
# Identifies the storage, hosts with the same ID share disks (used by live migration to skip copying disks)
if [ ! -f $SHARED/.kloudust_storage_id ] && ! cat /proc/sys/kernel/random/uuid | sudo tee $SHARED/.kloudust_storage_id > /dev/null; then
    exitFailed "Unable to write the storage ID."; fi

if ! sudo mkdir -p $SHARED/.lockspace; then exitFailed "Unable to create $SHARED/.lockspace."; fi


printf "\n\nPointing the shared Kloudust folders to the shared storage\n"
for D in $SHARED_DIRS; do linkDirToShared $D; done

# listed after the swap, a VM starting from now on opens the shared path, so its local disk is never in use
RUNNING_DISKS=""
if command -v virsh > /dev/null; then for VM in `sudo virsh list --name`; do
    RUNNING_DISKS="$RUNNING_DISKS
`sudo virsh domblklist $VM --details | awk -v s="$SHARED/" '$2=="disk" && index($4,s)!=1 {n=split($4,p,"/"); print p[n]}'`"
done; fi

printf "\n\nMoving the shared resources to the shared storage\n"
for D in $SHARED_DIRS; do
    if [ "$D" == "disks" ]; then copyLocalToShared $D "$RUNNING_DISKS"; else copyLocalToShared $D; fi
done


if command -v virsh > /dev/null; then
    printf "\n\nMoving disks of running VMs live to the shared storage\n"
    for VM in `sudo virsh list --name`; do
        QEMU_PID=`sudo cat /run/libvirt/qemu/$VM.pid` || exitFailed "Unable to find the QEMU process of $VM."
        while read T F; do
            if [[ "$F" == $SHARED/* ]]; then continue; fi    # already moved
            if [[ "$F" != /kloudust/disks/* ]] && [[ "$F" != /kloudust/local/disks/* ]]; then continue; fi
            B=`basename "$F"`; DEST=$SHARED/disks/$B
            # move only disks QEMU has open from a local copy, a VM started after the swap already runs from $DEST
            if ! sudo find /proc/$QEMU_PID/fd -lname "`readlink -f /kloudust/local`/disks*/$B*" | grep -q .; then continue; fi
            if sudo virsh blockjob $VM $T --info 2>/dev/null | grep -q "Block Copy"; then
                echo Cancelling the disk copy of $VM $T left over from an interrupted run
                if ! sudo virsh blockjob $VM $T --abort; then exitFailed "Unable to cancel the old disk copy of $VM $T."; fi
            fi
            echo Moving $VM disk $F to $DEST
            sudo rm -f "$DEST"    # partial copy from an interrupted run, the VM still uses its local disk
            if ! sudo virsh blockcopy $VM $T --dest "$DEST" --format qcow2 --wait --verbose --pivot --transient-job; then
                sudo rm -f "$DEST"; exitFailed "Live disk move failed for $VM disk $F, the VM is still running from its local disk."; fi
            for C in `localCopiesOf disks`; do sudo rm -f "$C/$B"; done     # stale now, the VM writes to $DEST
        done <<< "`sudo virsh domblklist $VM --details | awk '$2=="disk" {print $3, $4}'`"
        # blockcopy points the running VM at $SHARED/disks, keep its saved config on the stable /kloudust/disks path,
        # --security-info keeps its VNC password, the console needs it
        XMLFILE=`mktemp`
        if ! sudo virsh dumpxml --inactive --security-info $VM | sed "s|$SHARED/disks/|/kloudust/disks/|g" > $XMLFILE || ! sudo virsh define $XMLFILE; then
            rm -f $XMLFILE; exitFailed "Unable to update the saved config of $VM."; fi
        rm -f $XMLFILE
    done
    for C in `localCopiesOf disks`; do sudo find "$C" -depth -type d -empty -delete; done
fi
for D in $SHARED_DIRS; do for C in `localCopiesOf $D`; do echo "WARNING!! Files left in $C (a VM stopped during the move?), re-run to move them: `sudo ls -A $C | xargs`"; done; done


echo "KD_SHARED_STORAGE_SIZE=`df -B1 --output=size $SHARED | tail -n1 | tr -d ' '`"    # addHostStorage.js saves it as the host's disk size
printf "\n\nShared storage added successfully\n"
exit 0
