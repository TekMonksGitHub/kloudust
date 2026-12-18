#!/bin/bash

# Prints the host's own system name (uname -n), which is not its Kloudust host name. addHostStorage.js reads it
# before setupSharedStorage.sh runs on any host, as the hosts already on the iSCSI storage must add this host to
# their OCFS2 cluster config by this name before it mounts the shared disk.
echo "KD_NATIVE_HOST_NAME=`uname -n`"
exit 0
