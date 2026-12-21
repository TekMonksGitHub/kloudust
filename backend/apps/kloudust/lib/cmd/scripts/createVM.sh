#!/bin/bash

# Params
# {1} VM Name - no spaces
# {2} VM Description - can have spaces
# {3} VCPUS
# {4} Memory in MB
# {5} Disk Size in GB
# {6} Install disk name
# {7} Install disk download URI, CURL will be used
# {8} OS Variant as per virt-install --os-variant list
# {9} true means this is a pre-installed cloud image, false means no it is an ISO
# {10} Cloudinit YAML data or undefined if not available
# {11} Org which owns this VM
# {12} Project which owns this VM
# {13} Force overwrite, if VM with same name exists overwrite it
# {14} Max cores
# {15} Max memory
# {16} Additional virt-install params
# {17} No guest agent - By default QEMU Guest Agent is enabled, if this is true it is disabled
# {18} Network name - By default vnet.KD_DEFAULT_HOST_NETWORK variable is used, set to none if no default network should be used
# {19} VM Nano ID - The ID for the VM which should be unique, used to create vnet connections - max 10 characters
# {20} The virt-install --cpu argument, built from the CPU model family recorded for the host

NAME="{1}"
DESCRIPTION="{2}"
VCPUS={3}
MEMORY={4}
DISK_SIZE={5}
INSTALL_DISK="{6}"
INSTALL_URI="{7}"
OS_VARIANT={8}
CLOUD_IMAGE={9}
CLOUDINIT_USERDATA="{10}"
ORG="{11}"
ORG="${ORG// /_}"
PROJECT="{12}"
FORCE_OVERWRITE={13}
MAX_VCPUS={14}
MAX_MEMORY={15}
VIRT_INSTALL_PARAMS="{16}"
NO_GUEST_AGENT={17}
KVM_NETWORK_NAME={18}
VM_NANO_ID={19}
CPU_MODEL_ARG="{20}"
DONT_CACHE_IMAGE="{21}"
DONT_CACHE_IMAGE=${DONT_CACHE_IMAGE:-"false"}

function removeTempImg() {
    if [ "$DONT_CACHE_IMAGE" == "true" ]; then
        rm -f "/kloudust/local/temp/$INSTALL_DISK"
    fi
}

function exitFailed() {
    removeTempImg
    echo Failed
    exit 1
}

# only used once virt-install has created the VM in this run, so a VM that existed before is never removed
function exitFailedRemoveVM() {
    virsh destroy $NAME
    if virsh undefine $NAME --nvram; then
        rm -f /kloudust/shared/disks/$NAME.qcow2
    else
        echo Error: Unable to remove VM $NAME, it must be deleted manually. >&2
    fi
    exitFailed
}

function waitProcessKilled() {
    PID=$1
    TIME_TO_WAIT=$2

    WAITED_SO_FAR=0
    while [ $WAITED_SO_FAR -lt $TIME_TO_WAIT ]; do
        ps --pid $PID
        if [ "$?" == "1" ]; then return 0; 
        else 
            sleep 5
            WAITED_SO_FAR=$(($WAITED_SO_FAR+5))
        fi
    done
    return 1
}

SPACE_PATTERN=" |'"
if [[ $NAME =~ $SPACE_PATTERN ]]; then 
    printf "VM name $NAME can't have spaces.\n"
    exitFailed
fi

if virsh list --all | grep "$NAME"; then
    if [ "$FORCE_OVERWRITE" == "true" ]; then
        printf "WARNING!! Deleting existing VM, force overwrite was true.\n"
        if ! virsh destroy $NAME; then exitFailed; fi
        if ! virsh undefine $NAME --nvram; then exitFailed; fi
    else
        printf "VM already exists. Use a different name.\n"
        exitFailed
    fi
fi

INSTALL_PATH="/kloudust/shared/catalog/$INSTALL_DISK"
if [ "$DONT_CACHE_IMAGE" == "true" ]; then
    INSTALL_PATH="/kloudust/local/temp/$INSTALL_DISK"
    printf "Downloading VM install disk temporarily.\n"
    if ! curl $INSTALL_URI > "$INSTALL_PATH"; then exitFailed; fi
elif [ ! -f "$INSTALL_PATH" ]; then
    printf "VM install disk not found cached locally. Downloading first.\n"
    # download aside then rename, the catalog may be shared and another host may be caching the same image
    TMP_PATH=`mktemp "$INSTALL_PATH.kdtmp.XXXXXX"` || exitFailed
    if ! curl $INSTALL_URI > "$TMP_PATH" || ! chmod 644 "$TMP_PATH" || ! mv -f "$TMP_PATH" "$INSTALL_PATH"; then
        rm -f "$TMP_PATH"; exitFailed; fi
fi

printf "Creating VM $NAME\n"

DISK="path=/kloudust/shared/disks/$NAME.qcow2,discard=unmap,format=qcow2"
BOOTCMD="--boot hd"
CLOUD_INIT="--cloud-init user-data=/kloudust/local/temp/ci_$NAME.yaml"
if [ "$CLOUD_IMAGE" == "true" ]; then # this is a cloud image file in QCow2 format, convert and load, else it is a CD-ROM ISO file
    if ! qemu-img convert -f qcow2 -O qcow2 "$INSTALL_PATH" /kloudust/shared/disks/$NAME.qcow2; then exitFailed; fi
    if ! qemu-img resize /kloudust/shared/disks/$NAME.qcow2 "$DISK_SIZE"G; then exitFailed; fi
    if [ "$CLOUDINIT_USERDATA" != "undefined" ] && [ -n "$CLOUDINIT_USERDATA" ]; then # check if a cloud init is provided 
        if ! printf "#cloud-config\n\n$CLOUDINIT_USERDATA" > /kloudust/local/temp/ci_$NAME.yaml; then exitFailed; fi
    else
        CLOUD_INIT=""
        echo !WARNING! $NAME is a cloud image but no cloud init was provided. Image may not boot or work properly.
    fi
else
    echo !WARNING! $NAME is being initialized using a non-cloud ready image. Manual install will be required.
    DISK="$DISK",size=$DISK_SIZE
    BOOTCMD="--cdrom $INSTALL_PATH"
    CLOUD_INIT=""
fi


if [[ "$OS_VARIANT" = win* ]]; then
    VIDEO_MODEL=vga
    MAX_MEMORY=$(( MAX_MEMORY > MEMORY ? MAX_MEMORY : MEMORY ))
    MEMORY_ARGS="$MEMORY,maxMemory=$MAX_MEMORY,maxMemory.slots=16"
    CPU_MODEL_ARG="${CPU_MODEL_ARG:---cpu host-model},cell0.cpus=0-$(($MAX_VCPUS-1)),cell0.memory=$(($MEMORY*1024))"
    if [ "$CLOUD_IMAGE" != "true" ]; then
        WIN_DISK_ARGS="--disk /kloudust/local/drivers/virtio-win.iso,device=cdrom"
    else    
        DISK="$DISK",bus=scsi
    fi
    WIN_KVM_ARGS="--features smm.state=on,kvm_hidden=on,hyperv_relaxed=on,hyperv_vapic=on,hyperv_spinlocks=on,hyperv_spinlocks_retries=8191 --clock hypervclock_present=yes"
    
    if [ "$CLOUD_IMAGE" == "true" ] && [ "$CLOUDINIT_USERDATA" != "undefined" ] && [ -n "$CLOUDINIT_USERDATA" ]; then
        RANDOMSTR=`echo $RANDOM | md5sum | cut -d" " -f1`
        DISKIMAGEPATH=/kloudust/local/temp/"$ORG"_"$PROJECT"_"$RANDOMSTR"_cidata
        DISKPATH="$DISKIMAGEPATH"/cidata.iso

        mkdir -p $DISKIMAGEPATH
        if ! printf "#cloud-config\n\n$CLOUDINIT_USERDATA" > "$DISKIMAGEPATH"/user-data; then exitFailed; fi
        if ! printf "instance-id: windows-$ORG-$PROJECT-$RANDOMSTR\n" > "$DISKIMAGEPATH"/meta-data; then exitFailed; fi
        genisoimage -output $DISKPATH -V cidata -r -J "$DISKIMAGEPATH"/user-data "$DISKIMAGEPATH"/meta-data
        CLOUD_INIT="--disk path=$DISKPATH,device=cdrom --install no_install=yes"
    else
        echo !WARNING! $NAME is being initialized using a non-cloud ready image. Manual install will be required.
        CLOUD_INIT=""
    fi
else
    VIDEO_MODEL=virtio
    WIN_DISK_ARGS=""
    WIN_KVM_ARGS=""
    MEMORY_ARGS="currentMemory=$MEMORY,maxmemory=$MAX_MEMORY"
fi;

# Placeholder password, it only enables VNC password auth - accessVMConsole sets the real one per session
VNC_ARGS="--graphics vnc,listen=none,password=$(od -An -tx1 -N4 /dev/urandom | tr -d ' \n')"

QEMU_GUEST_AGENT="--channel unix,target_type=virtio,name=org.qemu.guest_agent.0"
if [[ "$NO_GUEST_AGENT" = true ]]; then QEMU_GUEST_AGENT=""; fi

BASE64_METADATA=`echo "iscloud=$CLOUD_IMAGE>>>installuri=$INSTALL_URI>>>installdisk=/kloudust/shared/catalog/$INSTALL_DISK>>>cloudinit=\"$CLOUDINIT_USERDATA\"" | base64 -w0`
if [ -z "$BASE64_METADATA" ]; then
	echo BASE64 metadata generation failed. >&2
	exitFailed
fi

NETWORK_ARGS="--network network=$KVM_NETWORK_NAME,target=$VM_NANO_ID,model=virtio"
if [ "$KVM_NETWORK_NAME" == "none" ]; then      # special none network
    NETWORK_ARGS="--network none" 
fi

# Configure every vCPU slot at VM definition time so the VM is hotplug-ready
# before its first boot. vCPU 0 must remain enabled and non-hotpluggable.
VCPU_HOTPLUG_XML_ARGS=(--xml xpath.create=./vcpus)
for ((i=0; i<MAX_VCPUS; i++)); do
    XML_INDEX=$((i + 1))
    VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.create=./vcpus/vcpu[$XML_INDEX]")
    VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@id=$i")

    if [ "$i" -eq 0 ]; then
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@enabled=yes")
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@hotpluggable=no")
    elif [ "$i" -lt "$VCPUS" ]; then
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@enabled=yes")
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@hotpluggable=yes")
    else
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@enabled=no")
        VCPU_HOTPLUG_XML_ARGS+=(--xml "xpath.set=./vcpus/vcpu[$XML_INDEX]/@hotpluggable=yes")
    fi
done
VCPU_HOTPLUG_XML_ARGS_STRING="${VCPU_HOTPLUG_XML_ARGS[*]}"

if ! virt-install --name $NAME --metadata name=$NAME --metadata title="$DESCRIPTION" \
    --metadata description=$BASE64_METADATA \
    --vcpus $VCPUS,maxvcpus=$MAX_VCPUS \
    "${VCPU_HOTPLUG_XML_ARGS[@]}" \
    --memory $MEMORY_ARGS \
    --disk $DISK \
    --os-variant $OS_VARIANT \
    --controller type=scsi,model=virtio-scsi \
    --noautoconsole \
    --virt-type kvm \
    --video model=$VIDEO_MODEL \
    $NETWORK_ARGS \
    $VNC_ARGS \
    $VIRT_INSTALL_PARAMS \
    $CPU_MODEL_ARG \
    $QEMU_GUEST_AGENT \
    $WIN_KVM_ARGS \
    $WIN_DISK_ARGS \
    $BOOTCMD $CLOUD_INIT; then exitFailed; fi

printf "\n\nEnabling autostart\n"
if ! virsh autostart $NAME; then exitFailedRemoveVM; fi

printf "\n\nGenerating metadata\n"
cat <<EOF > /kloudust/shared/metadata/$NAME.metadata
INSTALL="virt-install --name $NAME --metadata name=$NAME --metadata title=\"$DESCRIPTION\" \
    --metadata description=$BASE64_METADATA \
    --vcpus $VCPUS,maxvcpus=$MAX_VCPUS \
    $VCPU_HOTPLUG_XML_ARGS_STRING \
    --memory $MEMORY_ARGS \
    --disk $DISK \
    --os-variant $OS_VARIANT \
    --controller type=scsi,model=virtio-scsi \
    --noautoconsole \
    --virt-type kvm \
    --video model=$VIDEO_MODEL \
    $NETWORK_ARGS \
    $VNC_ARGS \
    $VIRT_INSTALL_PARAMS \
    $QEMU_GUEST_AGENT \
    $WIN_KVM_ARGS \
    $WIN_DISK_ARGS \
    $BOOTCMD $CLOUD_INIT"
NAME="$NAME"
DESCRIPTION="$DESCRIPTION"
VCPUS=$VCPUS
MAX_VCPUS=$MAX_VCPUS
MEMORY=$MEMORY
MAX_MEMORY=$MAX_MEMORY
DISK_SIZE=$DISK_SIZE
INSTALL_DISK="$INSTALL_DISK"
INSTALL_URI="$INSTALL_URI"
OS_VARIANT=$OS_VARIANT
CLOUD_IMAGE=$CLOUD_IMAGE
CLOUDINIT_USERDATA="$CLOUDINIT_USERDATA"
ORG="$ORG"
PROJECT="$PROJECT"
EOF
if ! virsh dumpxml --inactive --security-info $NAME > /kloudust/shared/metadata/$NAME.xml; then exitFailedRemoveVM; fi

# this seems to stop cloudinit - we can't really do this - reason was that first
# reboot doesn't auto restart VM - the solution is to add a wait in reboot command
# or make it manually shut down and start so it does start
#printf "Performing an initial restart cycle to stablize"
#if shutdownVM $NAME; then virsh start $NAME; fi

printf "\n\nVM created successfully\n"
removeTempImg
exit 0