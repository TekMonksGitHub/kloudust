#!/bin/bash

# {1}: true to migrate VMs first; false to destroy them.
MIGRATE_VMS="{1}"

set -e
set -o pipefail

if [ "$MIGRATE_VMS" != "true" ] && [ "$MIGRATE_VMS" != "false" ]; then
    echo "migrateVMs must be true or false" >&2
    exit 1
fi

virsh list --all --name > doms.txt

if [ "$MIGRATE_VMS" = "true" ]; then
    if grep -q '[^[:space:]]' doms.txt; then
        echo "VMs remain after migration; cleanup aborted." >&2
        exit 1
    fi
else
    cat doms.txt | xargs -r -n 1 virsh destroy
    cat doms.txt | xargs -r -n 1 virsh undefine
fi

rm doms.txt
rm -rf /kloudust
sudo shutdown -h +1
echo "Host cleaned. Shutdown scheduled in one minute."