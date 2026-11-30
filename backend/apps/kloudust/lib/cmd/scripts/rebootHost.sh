#!/bin/bash

function exitFailed() {
    echo Failed
    exit 1
}

printf "Rebooting the host now\n"
sudo reboot
exit 0