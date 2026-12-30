#!/bin/bash

#########################################################################################################
# Installs k3s on a Kubernetes node. Runs once inside the node's VM, started by its cloud-init, and deletes
# itself when k3s is running. It waits for the Vnet IP, which the cluster's setup assigns last.
# (C) 2026 TekMonks. All rights reserved.
# LICENSE: See LICENSE file.
#########################################################################################################
# kubernetes.js adds these variables above this script
#   ROLE - server (master) or agent (worker), NODE_IP - this node's Vnet IP, MASTER_IP - the master's Vnet IP
#   ADMIN - the VM's admin user, gets the kubeconfig in its home folder
#   K3S_VERSION - blank for the latest stable, K3S_MIRROR - blank to install from the internet
# The cluster's setup puts these in TOKENS_FILE before it assigns the Vnet IP
#   AGENT_TOKEN - workers join with this, SERVER_TOKEN - only on the master
#########################################################################################################

TOKENS_FILE=/etc/kloudust/k3s.tokens
K3S_CONF=/etc/rancher/k3s
K3S_AGENT=/var/lib/rancher/k3s/agent
SERVICE=k3s; [ "$ROLE" = agent ] && SERVICE=k3s-agent

function writeKubeletConfig() {     # gives pods time to stop when the VM shuts down
    mkdir -p $K3S_AGENT/etc/kubelet.conf.d
    cat > $K3S_AGENT/etc/kubelet.conf.d/10-kd-shutdown.conf <<EOF
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
shutdownGracePeriod: 30s
shutdownGracePeriodCriticalPods: 10s
EOF
}

function writeMasterConfig() {
    cat > $K3S_CONF/config.yaml <<EOF
token: $SERVER_TOKEN
agent-token: $AGENT_TOKEN
node-ip: $NODE_IP
flannel-iface: $IFACE
EOF
    [ -n "$PUBLIC_IP" ] && cat >> $K3S_CONF/config.yaml <<EOF
tls-san: [$PUBLIC_IP]
node-external-ip: $PUBLIC_IP
EOF
}

function writeWorkerConfig() {
    cat > $K3S_CONF/config.yaml <<EOF
server: https://$MASTER_IP:6443
token: $AGENT_TOKEN
node-ip: $NODE_IP
flannel-iface: $IFACE
with-node-id: true
EOF
}

function installFromInternet() {
    curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=$K3S_VERSION INSTALL_K3S_BIN_DIR=/usr/bin sh -s - $ROLE
}

function installFromMirror() {
    local IMAGES=k3s-airgap-images-amd64.tar.zst
    mkdir -p $K3S_AGENT/images
    curl -sfL -o $K3S_AGENT/images/$IMAGES $K3S_MIRROR/$K3S_VERSION/$IMAGES

    [ -d /usr/share/selinux ] && installSELinuxRPMs
    curl -sfL $K3S_MIRROR/install.sh | INSTALL_K3S_VERSION=$K3S_VERSION INSTALL_K3S_ARTIFACT_URL=$K3S_MIRROR \
        INSTALL_K3S_BIN_DIR=/usr/bin INSTALL_K3S_SKIP_SELINUX_RPM=true INSTALL_K3S_SKIP_START=true sh -s - $ROLE
    [ -d /usr/share/selinux ] && chcon -u system_u -r object_r -t container_runtime_exec_t /usr/bin/k3s
    systemctl start $SERVICE
}

function installSELinuxRPMs() {     # must match the image's EL version
    local RPMS=$K3S_MIRROR/rpm/el$(. /etc/os-release; echo "${VERSION_ID%%.*}")
    curl -sfL -o /tmp/container-selinux.rpm $RPMS/container-selinux.rpm &&
        curl -sfL -o /tmp/k3s-selinux.rpm $RPMS/k3s-selinux.rpm &&
        dnf install -y --disablerepo='*' /tmp/container-selinux.rpm /tmp/k3s-selinux.rpm && return
    echo "kd-k3s: SELinux RPMs from $RPMS failed to download or install, check they match this image" >&2
    exit 1
}

function saveKubeconfig() {
    local KUBECONFIG=/home/$ADMIN/kubeconfig.yaml
    until [ -f $K3S_CONF/k3s.yaml ]; do sleep 5; done
    sed "s/127.0.0.1/${PUBLIC_IP:-$NODE_IP}/" $K3S_CONF/k3s.yaml > $KUBECONFIG
    chown $ADMIN: $KUBECONFIG && chmod 600 $KUBECONFIG
}

function installTimer() {       # {1} name, runs the script given on stdin every 2 minutes
    cat > /usr/local/bin/$1
    chmod 755 /usr/local/bin/$1
    printf "[Service]\nType=oneshot\nExecStart=/usr/local/bin/$1\n" > /etc/systemd/system/$1.service
    printf "[Timer]\nOnBootSec=5min\nOnUnitActiveSec=2min\n\n[Install]\nWantedBy=timers.target\n" > /etc/systemd/system/$1.timer
    systemctl daemon-reload && systemctl enable --now $1.timer
}

function installCleanupTimer() {    # on the master, forgets nodes which have been gone for 10 minutes
    installTimer kd-k3s-cleanup <<'EOF'
#!/bin/bash
READY='.status.conditions[?(@.type=="Ready")]'
k3s kubectl get nodes -o jsonpath="{range .items[*]}{.metadata.name} {$READY.status} {$READY.lastTransitionTime}{\"\n\"}{end}" |
while read -r NODE STATUS SINCE; do
    GONE_SECS=$(( $(date +%s) - $(date -d "$SINCE" +%s) ))
    if [ "$STATUS" = Unknown ] && [ $GONE_SECS -gt 600 ]; then k3s kubectl delete node "$NODE"; fi
done
EOF
}

function installRejoinTimer() {     # on workers, joins again if the master forgot this node while it was off
    installTimer kd-k3s-rejoin <<'EOF'
#!/bin/bash
KUBECTL="k3s kubectl --kubeconfig /var/lib/rancher/k3s/agent/kubelet.kubeconfig"
NODE=$($KUBECTL auth whoami -o jsonpath='{.status.userInfo.username}') || exit 0
if $KUBECTL get node "${NODE#system:node:}" 2>&1 | grep -q NotFound; then systemctl restart k3s-agent; fi
EOF
}

# setup assigns the Vnet IP, IFACE is the network card which has it
until IFACE=$(ip -o -4 addr show | awk -v ip="$NODE_IP/" 'index($4, ip) == 1 {print $2}'); [ -n "$IFACE" ]; do sleep 5; done
. $TOKENS_FILE

mkdir -p $K3S_CONF
writeKubeletConfig
if [ "$ROLE" = server ]; then
    # read from Kloudust's network config files, as the public IP may still be coming up. Blank if it has none
    PUBLIC_IP=$(ls /etc/netplan /etc/NetworkManager/system-connections 2>/dev/null |
        sed -nE 's/^(99-)?kd-ip-([0-9]+)_([0-9]+)_([0-9]+)_([0-9]+)\..*/\2.\3.\4.\5/p' | grep -vxF "$NODE_IP" | head -1)
    writeMasterConfig
else writeWorkerConfig; fi

if [ -n "$K3S_MIRROR" ]; then installFromMirror; else installFromInternet; fi

if [ "$ROLE" = server ]; then saveKubeconfig; installCleanupTimer; else installRejoinTimer; fi

systemctl is-active --quiet $SERVICE && rm -f "$0" $TOKENS_FILE
