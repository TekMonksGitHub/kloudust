#!/bin/bash

# Prints the host CPU vendor and the libvirt CPU models this host can run as JSON.
# Used to detect the CPU model for hosts added before CPU models were tracked.
#
# Params
# {1} The JSON out splitter

JSONOUT_SPLITTER="{1}"

CPUVENDOR=`lscpu | grep 'Vendor ID' | tr -s " " | cut -d":" -f2 | xargs`
CPUMODELS=`virsh domcapabilities --virttype kvm | grep -o "<model usable='yes'[^>]*>[^<]*</model>" | sed -E 's/.*>([^<]+)<\/model>/\1/' | paste -sd, -`

cat <<ENDJSON
$JSONOUT_SPLITTER
{
    "cpuvendor": "$CPUVENDOR",
    "cpumodels": "$CPUMODELS"
}
ENDJSON
exit 0
