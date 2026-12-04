#!/bin/bash

# Prints the host's system name, OCFS2 knows each iSCSI host by it (see addHostStorage.js)
echo "KD_HOST_NAME=`uname -n`"
exit 0
