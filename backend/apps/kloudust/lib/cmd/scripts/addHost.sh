#!/bin/bash

# Params
# {1} The new password for this host for the ID which is logged in to run this script
# {2} The JSON out splitter
# {3} The new SSH port, defaults to 22 if not provided
# {4} The agent port, defaults to 24 if not provided
# {5} The default host network, defaults to kddefault if not provided
# {8} true to skip the reboot at the end, addHost.js then sets up the shared storage and reboots

NEW_PASSWORD="{1}"
JSONOUT_SPLITTER="{2}"
CHANGED_SSH_PORT={3}
NEW_SSH_PORT=${CHANGED_SSH_PORT:-22}
INCOMING_AGENT_PORT={4}
AGENT_PORT=${INCOMING_AGENT_PORT:-24}
DEFAULT_KD_NET_IN={5}
DEFAULT_KD_NET=${DEFAULT_KD_NET_IN:-kddefault}
DEFAULT_KD_NET_BRIDGE="${DEFAULT_KD_NET}_br"
ENCRYPT_INTER_HOST_TRAFFIC={6}
SKIP_REBOOT="{8}"

function exitFailed() {
    echo Failed
    exit 1
}

# Points /kloudust/$1 to $2/$1. A real folder from an older Kloudust layout is left where it is, its VMs may be
# running, "Add shared storage" moves it safely
function linkDir() {
    local LINK=/kloudust/$1 TARGET=$2/$1
    if ! sudo mkdir -p $TARGET; then exitFailed; fi
    if [ -d $LINK ] && [ ! -L $LINK ]; then return; fi
    if ! sudo ln -sfn $TARGET $LINK; then exitFailed; fi
}

function printConfig() {
    CORESPERCPU=`lscpu | grep "Core(s) per socket" | tr -s " " | cut -d":" -f2 | xargs`
    SOCKETS=`lscpu | grep Socket | tr -s " " | cut -d":" -f2 | xargs`
    CORES=`lscpu | grep '^CPU(s):' | tr -s " " | cut -d":" -f2 | xargs`
    PROCESSORMAKER=`lscpu | grep 'Vendor ID' | tr -s " " | cut -d":" -f2 | xargs`
    PROCESSORNAME=`lscpu | grep 'Model name' | tr -s " " | cut -d":" -f2 | xargs`
    PROCESSORMODEL=`lscpu | grep 'Model:' | tr -s " " | cut -d":" -f2 | xargs`
    PROCESSORSPEED=`lscpu | grep 'CPU max MHz' | tr -s " " | cut -d":" -f2 | xargs`
    PROCESSORARCH=`lscpu | grep 'Architecture:' | tr -s " " | cut -d":" -f2 | xargs`
    if [ "$PROCESSORARCH" == "x86_64" ]; then PROCESSORARCH=amd64; fi
    MEMORY=`free -b | grep "Mem:" | tr -s " " | cut -d" " -f2`
    ROOTDISKTOTAL=`df -B1 /kloudust/disks/ | tail -n+2 | tr -s " " | cut -d" " -f2`
    NETSPEED=$((1073741824*$(networkctl status `networkctl | grep routable | grep ether | head -n1 | xargs | cut -d" " -f2` | grep -i speed | xargs | cut -d" " -f2 | cut -d"G" -f1)))
    OSRELEASE=$(printf "$(cat /etc/issue)" | head -n1 | xargs)
    # CPU models libvirt says this host can run, Kloudust picks the highest family from these
    CPUMODELS=`sudo virsh domcapabilities --virttype kvm | grep -o "<model usable='yes'[^>]*>[^<]*</model>" | sed -E 's/.*>([^<]+)<\/model>/\1/' | paste -sd, -`

cat <<ENDJSON
$1
{
    "cores": "$CORES",
    "memory": "$MEMORY",
    "disk": "$ROOTDISKTOTAL",
    "netspeed": "$NETSPEED",
    "processor": "$PROCESSORMAKER:$PROCESSORNAME:$PROCESSORMODEL:$PROCESSORSPEED",
    "processorarchitecture": "$PROCESSORARCH",
    "sockets": "$SOCKETS",
    "cpuvendor": "$PROCESSORMAKER",
    "cpumodels": "$CPUMODELS",
    "ostype": "$OSRELEASE",
    "sshport": "$NEW_SSH_PORT"
}
ENDJSON
}


printf "Updating the system\n"
if [ -f "`which yum`" ]; then 
    if ! sudo yum -y install epel-release; then exitFailed; fi
    if ! sudo yum -y update; then exitFailed; fi
else 
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y update; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y upgrade; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y autoremove; then exitFailed; fi
fi


printf "Installing required software\n"
if [ -f "`which yum`" ]; then 
    if ! sudo yum -y install fail2ban; then exitFailed; fi
    if ! sudo yum -y install sshpass; then exitFailed; fi
    if ! sudo yum -y install jq; then exitFailed; fi
    if ! sudo yum -y install rsync nfs-utils cifs-utils; then exitFailed; fi
    if ! sudo yum -y install ipvsadm jq; then exitFailed; fi
    if [ "$ENCRYPT_INTER_HOST_TRAFFIC" == "true" ] && ! sudo yum -y install strongswan; then exitFailed; fi
    if ! sudo yum -y install qemu-kvm libvirt virt-top bridge-utils libguestfs-tools virt-install tuned genisoimage; then exitFailed; fi
    if ! sudo yum -y install python3-websockify; then exitFailed; fi
    if ! sudo systemctl stop firewalld; then exitFailed; fi
    if ! sudo systemctl disable firewalld; then exitFailed; fi
    if ! sudo systemctl mask firewalld; then exitFailed; fi
    if ! sudo yum -y install iptables-services; then exitFailed; fi
else
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install fail2ban; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install sshpass; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install jq; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install rsync nfs-common cifs-utils open-iscsi ocfs2-tools; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install ipvsadm; then exitFailed; fi
    if [ "$ENCRYPT_INTER_HOST_TRAFFIC" == "true" ] && ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install strongswan; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install net-tools iptables-persistent; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install qemu-system-x86 libvirt-daemon-system libvirt-clients bridge-utils virtinst libosinfo-bin guestfs-tools tuned genisoimage; then exitFailed; fi
    if ! yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install websockify; then exitFailed; fi
    # Remove snapd on Ububtu as it opens outgoing connections to the snap store
    # Also remove ufw as we will use nftables directly 
    snap list 2>/dev/null | egrep -v 'base$|snapd$|Notes$' | awk '{print $1}' | xargs -I{} sudo snap remove {} --purge 2>/dev/null || true
    sudo apt purge -y snapd 2>/dev/null || true
    rm -rf ~/snap
    sudo apt purge -y ufw
    sudo apt -y autoremove && sudo apt-mark hold snapd ufw
fi


printf "\n\nSecuring the system against SSH attacks\n"
sudo tee /tmp/kdfail2ban.jail.local > /dev/null <<EOF
[DEFAULT]
# Ban hosts for one hour:
bantime = 3600

# Override /etc/fail2ban/jail.d/00-firewalld.conf:
banaction = nftables-multiport
banaction_allports = nftables-allports

[sshd]
enabled = true
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo mv /tmp/kdfail2ban.jail.local /etc/fail2ban/jail.local; then exitFailed; fi
if ! sudo chown root:root /etc/fail2ban/jail.local; then exitFailed; fi
if ! sudo systemctl enable --now fail2ban; then exitFailed; fi


printf "\n\nEnabling hypervisor\n"
if ! sudo systemctl enable --now libvirtd; then exitFailed; fi
if ! sudo lsmod | grep -i kvm; then exitFailed; fi
if ! sudo systemctl enable --now tuned; then exitFailed; fi
if ! sudo tuned-adm profile virtual-host; then exitFailed; fi


printf "\n\nEnabling virtlockd so a VM disk can only be used by one running VM across all hosts\n"
if ! sudo grep -qE '^\s*lock_manager\s*=\s*"lockd"' /etc/libvirt/qemu.conf; then
    if ! echo 'lock_manager = "lockd"' | sudo tee -a /etc/libvirt/qemu.conf > /dev/null; then exitFailed; fi
fi
# lock small files on the shared storage (a local folder without one) instead of the disks, CIFS fails every read of a
# locked disk. setupSharedStorage.sh checks for this line.
if ! sudo mkdir -p /kloudust/shared/.lockspace || ! sudo touch /etc/libvirt/qemu-lockd.conf ||
    ! sudo sed -i '/^\s*file_lockspace_dir\s*=/d' /etc/libvirt/qemu-lockd.conf ||
    ! echo 'file_lockspace_dir = "/kloudust/shared/.lockspace"' | sudo tee -a /etc/libvirt/qemu-lockd.conf > /dev/null; then exitFailed; fi
if ! sudo systemctl enable --now virtlockd.socket; then exitFailed; fi
# for the shared storage, harmless without one: libvirtd waits for it on boot, SELinux lets VMs use NFS and CIFS files
if ! sudo mkdir -p /etc/systemd/system/libvirtd.service.d || ! printf "[Unit]\nRequiresMountsFor=/kloudust/shared\n" |
    sudo tee /etc/systemd/system/libvirtd.service.d/kloudust-shared.conf > /dev/null || ! sudo systemctl daemon-reload; then exitFailed; fi
if command -v selinuxenabled > /dev/null && selinuxenabled && ! sudo setsebool -P virt_use_nfs=1 virt_use_samba=1; then exitFailed; fi
if ! sudo systemctl restart libvirtd; then exitFailed; fi


printf "\n\nDisabling libvirt default networking\n"
sudo virsh net-destroy default &> /dev/null
sudo virsh net-autostart --network default --disable &> /dev/null
sudo virsh net-undefine default &> /dev/null


printf "\n\nCreating Kloudust Structures\n"
# Resources a VM needs to run on any host live on the shared storage (setupSharedStorage.sh moves them there after
# this script) or locally if there is none. Host specific resources are always local. /kloudust/<dir> is a symlink.
SHARED_BASE=/kloudust/local
if mountpoint -q /kloudust/shared; then SHARED_BASE=/kloudust/shared; fi
SHARED_DIRS="catalog disks metadata snapshots recyclebin"
for D in $SHARED_DIRS; do linkDir $D $SHARED_BASE; done
for D in drivers temp system etc; do linkDir $D /kloudust/local; done
if ! sudo mkdir -p /kloudust/system/hostinit; then exitFailed; fi
if ! sudo mkdir -p /kloudust/system/vmhooks; then exitFailed; fi
if ! sudo mkdir -p /kloudust/system/firewall; then exitFailed; fi


printf "\n\nDownloading additional drivers\n"
if [ "$(sudo cat /kloudust/drivers/virtio-win.version 2>/dev/null)" != "virtio-win-0.1.240.iso" ]; then
    if ! sudo bash -c "curl -L https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/archive-virtio/virtio-win-0.1.240-1/virtio-win-0.1.240.iso > /kloudust/drivers/virtio-win.iso"; then exitFailed; fi
    if ! sudo bash -c  'echo "virtio-win-0.1.240.iso" > /kloudust/drivers/virtio-win.version'; then exitFailed; fi
fi;


printf "\n\nGiving permissions to Kloudust folders to KVM\n"
if [ -f "`which yum`" ]; then KVM_GROUP=qemu; else KVM_GROUP=libvirt; fi
if ! sudo chgrp $KVM_GROUP /kloudust/ || ! sudo chgrp -R $KVM_GROUP /kloudust/local/; then exitFailed; fi
# not recursive on shared storage, the files there belong to all hosts
for D in $SHARED_DIRS; do if ! sudo chgrp $KVM_GROUP $SHARED_BASE/$D; then exitFailed; fi; done


printf "\n\nAdding the default Kloudust network\n"
if [ -n "$(sudo virsh net-list --all --name | grep -xF $DEFAULT_KD_NET)" ]; then    # delete old network if found
    sudo virsh net-destroy $DEFAULT_KD_NET &> /dev/null
    if ! sudo virsh net-undefine $DEFAULT_KD_NET; then exitFailed; fi
fi
sudo tee /kloudust/temp/$DEFAULT_KD_NET.xml > /dev/null <<EOF
<network>
  <name>$DEFAULT_KD_NET</name>
  <bridge name='$DEFAULT_KD_NET_BRIDGE' stp='off'/>
  <forward mode='nat'/>
  <ip address='192.168.0.1' netmask='255.255.0.0'>
    <dhcp>
      <range start='192.168.0.2' end='192.168.255.254'/>
    </dhcp>
  </ip>
</network>
EOF
if [ $? -ne 0 ]; then exitFailed; fi
sudo virsh net-destroy $DEFAULT_KD_NET &> /dev/null
virsh net-undefine $DEFAULT_KD_NET &> /dev/null
if ! sudo virsh net-define /kloudust/temp/$DEFAULT_KD_NET.xml; then exitFailed; fi
if ! sudo virsh net-autostart $DEFAULT_KD_NET; then exitFailed; fi  # reboot will start it  

# Setup the run-parts KD service which starts our services and some basic services under it
sudo tee "/usr/lib/systemd/system/kd-startup.service" > /dev/null <<EOF
[Unit]
Description=Run KD startup scripts on boot
After=multi-user.target

[Service]
Type=oneshot
ExecStart=/usr/bin/run-parts --regex ".*" /kloudust/system/hostinit
StandardOutput=append:/var/log/kdrunparts.log
StandardError=append:/var/log/kdrunparts.log

[Install]
WantedBy=multi-user.target
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo systemctl enable kd-startup.service; then exitFailed; fi    


# Create VM hooks master script
if ! sudo mkdir -p /etc/libvirt/hooks; then exitFailed; fi  
sudo tee "/etc/libvirt/hooks/qemu" > /dev/null <<EOF
#!/bin/bash
# Loop through each executable file in the VM hooks directory
for HOOK_SCRIPT in "/kloudust/system/vmhooks"/*; do
    if [ -x "\$HOOK_SCRIPT" ] && [ -f "\$HOOK_SCRIPT" ]; then
        echo "\$(date '+%Y-%m-%d %H:%M:%S') Running hook \$HOOK_SCRIPT with args: \$@" >> /kloudust/temp/kdlog
        /bin/bash "\$HOOK_SCRIPT" "\$@"
        echo "\$(date '+%Y-%m-%d %H:%M:%S') Hook \$HOOK_SCRIPT exited with code: \$?" >> /kloudust/temp/kdlog
    fi
done
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo chmod +x /etc/libvirt/hooks/qemu; then exitFailed; fi  


# Create firewall hook script for VMs
sudo tee "/kloudust/system/vmhooks/010-start-vmfirewall" > /dev/null <<EOF
#!/bin/bash
if [ -n "\$1" ] && ([ "\$2" != "started" ] || [ "\$3" != "begin" ]); then exit 0; fi
VM_NAME="\$1"
for FW_SCRIPT in /kloudust/system/firewall/fw_\${VM_NAME}_*.sh; do
    [ -f "\$FW_SCRIPT" ] || continue
    /bin/bash "\$FW_SCRIPT"
    echo "\$(date '+%Y-%m-%d %H:%M:%S') Firewall re-applied for \${VM_NAME} from \${FW_SCRIPT}." >> /kloudust/temp/kdlog
done
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo chmod +x /kloudust/system/vmhooks/010-start-vmfirewall; then exitFailed; fi  



# Create NFT firewall auto-restart service on host reboot
sudo tee "/kloudust/system/hostinit/000-start-nftables" > /dev/null <<EOF
#!/bin/bash
/usr/bin/systemctl restart nftables.service
sudo systemctl restart libvirtd  # this sets up LIBVIRT iptables
echo "\$(date '+%Y-%m-%d %H:%M:%S') NFT tables restored." >> /kloudust/temp/kdlog
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo chmod +x /kloudust/system/hostinit/000-start-nftables; then exitFailed; fi  
 

# Create default network start service as virsh net-autostart is not reliable
sudo tee "/kloudust/system/hostinit/010-start-$DEFAULT_KD_NET-net" > /dev/null <<EOF
#!/bin/bash
VIRSH=\`command -v virsh\`
if ! \$VIRSH net-info $DEFAULT_KD_NET 2>/dev/null | grep -q "Active:.*yes"; then    # start the net if not already active
    ip link set $DEFAULT_KD_NET_BRIDGE down &> /dev/null                            # Cleanup if needed
    ip link delete $DEFAULT_KD_NET_BRIDGE type bridge &> /dev/null                  # Cleanup if needed
    \$VIRSH net-start $DEFAULT_KD_NET
    echo "\$(date '+%Y-%m-%d %H:%M:%S') $DEFAULT_KD_NET started." >> /kloudust/temp/kdlog
fi
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo chmod +x /kloudust/system/hostinit/010-start-$DEFAULT_KD_NET-net; then exitFailed; fi  

printf "\n\nSetting up IPVS kernel modules\n"
sudo tee "/etc/modules-load.d/ipvs.conf" > /dev/null <<EOF
ip_vs
nf_conntrack
xt_ipvs
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo modprobe ip_vs; then exitFailed; fi
if ! sudo modprobe nf_conntrack; then exitFailed; fi
if ! sudo modprobe xt_ipvs; then exitFailed; fi

printf "\n\nSetting up Bridge Netfilter kernel module for virtual machine firewall support\n"
if ! echo "br_netfilter" | sudo tee /etc/modules-load.d/br_netfilter.conf > /dev/null; then exitFailed; fi
if ! sudo modprobe br_netfilter; then exitFailed; fi
sudo tee "/etc/sysctl.d/99-bridge-nf.conf" > /dev/null <<EOF
net.bridge.bridge-nf-call-iptables=1
net.bridge.bridge-nf-call-ip6tables=1
net.bridge.bridge-nf-call-arptables=1
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! sudo sysctl -p /etc/sysctl.d/99-bridge-nf.conf > /dev/null; then exitFailed; fi


printf "\n\nSetting up the host firewall, packet forwarding, ARP proxy and IPVS connection tracking support\n"
if ! sudo systemctl stop nftables; then exitFailed; fi                                    # Reboot will restart it
if ! sudo nft flush ruleset; then exitFailed; fi                                          # This clears libvirt entries but reboot restores them apparently
if ! sudo nft add table inet kdhostfirewall; then exitFailed; fi
if ! sudo nft add chain inet kdhostfirewall input { type filter hook input priority filter\; }; then exitFailed; fi
if ! sudo nft add rule inet kdhostfirewall input iif lo accept; then exitFailed; fi
if ! sudo nft add rule inet kdhostfirewall input iifname $DEFAULT_KD_NET_BRIDGE accept; then exitFailed; fi
if ! sudo nft add rule inet kdhostfirewall input ct state established,related accept; then exitFailed; fi
if ! sudo nft add rule inet kdhostfirewall input tcp dport $NEW_SSH_PORT accept; then exitFailed; fi
if ! sudo nft add rule inet kdhostfirewall input tcp dport $AGENT_PORT accept; then exitFailed; fi          #Agent port
if ! sudo nft add rule inet kdhostfirewall input udp dport 8472 accept; then exitFailed; fi   # VxLAN port
if ! sudo nft add rule inet kdhostfirewall input tcp dport 7777 accept; then exitFailed; fi   # OCFS2 between iSCSI hosts, it drops hosts not in its node list
if [ "$ENCRYPT_INTER_HOST_TRAFFIC" == "true" ]; then
    if ! sudo nft add rule inet kdhostfirewall input udp dport 500 accept; then exitFailed; fi
    if ! sudo nft add rule inet kdhostfirewall input udp dport 4500 accept; then exitFailed; fi
    if ! sudo nft add rule inet kdhostfirewall input ip protocol esp accept; then exitFailed; fi
    if [ -f "`which yum 2>/dev/null`" ]; then SWAN_SVC=strongswan; else SWAN_SVC=strongswan-starter; fi
    if ! sudo systemctl enable --now $SWAN_SVC; then exitFailed; fi
fi
if ! sudo nft add rule inet kdhostfirewall input tcp dport 49152-49215 accept; then exitFailed; fi  # Migration port range
if ! sudo nft add chain inet kdhostfirewall input { policy drop\; }; then exitFailed; fi

# Kloudust Host based firewall and persistence.
if ! sudo mkdir -p /etc/nftables.d; then exitFailed; fi
sudo tee /etc/nftables.conf > /dev/null <<'EOF'
#!/usr/sbin/nft -f
include "/etc/nftables.d/*.nft"
EOF
if [ $? -ne 0 ]; then exitFailed; fi
if ! { echo "table inet kdhostfirewall"; echo "delete table inet kdhostfirewall"; sudo nft list table inet kdhostfirewall; } | sudo tee /etc/nftables.d/kdhostfirewall.nft > /dev/null; then exitFailed; fi 
if ! sudo systemctl enable nftables; then exitFailed; fi                                  # Reboot will enforce the firewall
# Setup IP forwarding, ARP forwarding support and IPVS connection tracking
if ! echo 1 | sudo tee /proc/sys/net/ipv4/ip_forward > /dev/null; then exitFailed; fi   
if ! sudo grep -qxF 'net.ipv4.ip_forward=1' /etc/sysctl.conf; then
    if ! printf "\nnet.ipv4.ip_forward=1\n" | sudo tee -a /etc/sysctl.conf > /dev/null; then exitFailed; fi
fi
if ! echo 1 | sudo tee /proc/sys/net/ipv4/conf/all/proxy_arp > /dev/null; then exitFailed; fi
if ! sudo grep -qxF 'net.ipv4.conf.all.proxy_arp=1' /etc/sysctl.conf; then
    if ! printf "\nnet.ipv4.conf.all.proxy_arp=1\n" | sudo tee -a /etc/sysctl.conf > /dev/null; then exitFailed; fi
fi
if ! echo 1 | sudo tee /proc/sys/net/ipv4/vs/conntrack > /dev/null; then exitFailed; fi
if ! sudo grep -qxF 'net.ipv4.vs.conntrack=1' /etc/sysctl.conf; then
    if ! printf "\nnet.ipv4.vs.conntrack=1\n" | sudo tee -a /etc/sysctl.conf > /dev/null; then exitFailed; fi
fi
if ! sudo sysctl -p /etc/sysctl.conf; then exitFailed; fi


printf "\n\nChanging password and SSH ports, Kloudust is taking over the host\n"
if [ -f "`which yum`" ]; then 
    if ! echo "$NEW_PASSWORD" | passwd --stdin `whoami` > /dev/null; then exitFailed; fi
else
    if ! echo `whoami`:"$NEW_PASSWORD" | sudo chpasswd > /dev/null; then exitFailed; fi
fi
if ! sudo sed -i 's/^#\?[ ]*[Pp]ort[ ]\+[0-9]\+[ ]*$//g' /etc/ssh/sshd_config; then exitFailed; fi
if ! echo "Port $NEW_SSH_PORT" | sudo tee -a /etc/ssh/sshd_config > /dev/null; then exitFailed; fi
if ! touch ~/.hushlogin; then exitFailed; fi
if ! sudo systemctl daemon-reload; then exitFailed; fi
if [ "$SKIP_REBOOT" == "true" ]; then    # addHost.js sets up the shared storage over the new SSH port before the reboot
    # Ubuntu 22.10+ listens through ssh.socket, restarting it rebinds the port, restarting ssh makes sshd take the new socket
    if systemctl is-active --quiet ssh.socket; then SSH_UNITS="ssh.socket ssh"; elif [ -f "`which yum`" ]; then SSH_UNITS=sshd; else SSH_UNITS=ssh; fi
    if ! sudo systemctl restart $SSH_UNITS; then exitFailed; fi    # open sessions survive, only the listener restarts
fi

printf "\n\nHost initialization finished successfully. Rebooting in 1 minutes.\n"
printConfig $JSONOUT_SPLITTER
if [ "$SKIP_REBOOT" != "true" ]; then sudo nohup shutdown -r +1 &>/dev/null & fi     # Background reboot
exit 0
