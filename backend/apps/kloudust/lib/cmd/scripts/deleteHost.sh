#!/bin/bash

# Kills the host completely. Kloudust equivalent of rm -rf /
# BE VERY CAREFUL (or frankly NEVER call this script).

virsh list --all --name > doms.txt  # every VM listed
cat doms.txt | xargs -n 1 virsh destroy # every VM destroyed
cat doms.txt | xargs -n 1 virsh undefine # every VM undefined

# The shared storage belongs to all hosts: unmount it, and never delete through a mount
sed -i "\| /kloudust/shared |d" /etc/fstab
rm -f /etc/systemd/system/libvirtd.service.d/kloudust-shared.conf /etc/kloudust/nas.cred
umount /kloudust/shared /kloudust/shared_temp 2>/dev/null
rm -rf --one-file-system /kloudust    # all Kloudust data on this host gone, a storage still mounted is skipped
exit 0                                # always successful